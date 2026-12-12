// Keeps package.json, src/constants.ts and the settings types in step.
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { COMMANDS, CONTEXT_KEYS, HOOK_COMMANDS, TREE_COMMANDS, TREE_ITEM_CONTEXT, VIEW_CONTAINER_ID, VIEW_IDS } from '../../src/constants';
import { parseSettings, SETTING_KEYS } from '../../src/core/settings';
import { DEFAULT_SETTINGS, type Settings, type TreeFilterKind } from '../../src/model';

interface MenuItem {
  command?: string;
  submenu?: string;
  when?: string;
}

interface Manifest {
  engines: { vscode: string };
  devDependencies: Record<string, string>;
  contributes: {
    commands: { command: string; category?: string }[];
    menus: Record<string, MenuItem[]>;
    submenus: { id: string }[];
    viewsContainers: { activitybar: { id: string; icon?: string }[] };
    views: Record<string, { id: string; showCollapseAll?: boolean; when?: string }[]>;
    viewsWelcome: { view: string; contents: string; when?: string }[];
    configuration: { properties: Record<string, { default: unknown; enum?: unknown[]; enumDescriptions?: string[]; scope?: string }> };
  };
}

/** The repository root, from `out/test/unit`. */
const REPO_ROOT = join(__dirname, '../../..');
const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as Manifest;
const contributes = manifest.contributes;
const contributed = contributes.commands.map((entry) => entry.command);

/** The commands the spec lists for the Command Palette, plus Save Checkpoint. Every other command is internal. */
const PUBLIC_COMMANDS: readonly string[] = [
  COMMANDS.showAll,
  COMMANDS.showCurrent,
  COMMANDS.compareToCurrent,
  COMMANDS.compareToActive,
  COMMANDS.compareToPrevious,
  COMMANDS.compareSelected,
  COMMANDS.restore,
  COMMANDS.restoreDeleted,
  COMMANDS.purge,
  COMMANDS.relocateProject,
  COMMANDS.saveCheckpoint,
  COMMANDS.unpackArchives,
];

describe('package.json', () => {
  it('contributes exactly the commands in COMMANDS, each in the History category', () => {
    assert.deepEqual([...contributed].sort(), Object.values(COMMANDS).sort());
    for (const entry of contributes.commands) {
      assert.equal(entry.category, 'History', entry.command);
    }
  });

  it('splits the commands between sections B and C with none left over', () => {
    assert.deepEqual([...HOOK_COMMANDS, ...TREE_COMMANDS].sort(), Object.values(COMMANDS).sort());
  });

  it('hides every internal command from the Command Palette and no public one', () => {
    const hidden = (contributes.menus['commandPalette'] ?? []).filter((item) => item.when === 'false').map((item) => item.command);
    const internal = contributed.filter((command) => !PUBLIC_COMMANDS.includes(command));
    assert.deepEqual([...hidden].sort(), internal.sort());
  });

  it('only puts contributed commands and submenus into menus', () => {
    const submenus = contributes.submenus.map((entry) => entry.id);
    for (const [menu, items] of Object.entries(contributes.menus)) {
      for (const item of items) {
        if (item.command) {
          assert.ok(contributed.includes(item.command), `${menu}: unknown command ${item.command}`);
        } else {
          assert.ok(item.submenu && submenus.includes(item.submenu), `${menu}: unknown submenu ${item.submenu}`);
        }
      }
    }
  });

  it('matches row menus on the contextValue constants only', () => {
    const contexts: string[] = Object.values(TREE_ITEM_CONTEXT);
    for (const item of contributes.menus['view/item/context'] ?? []) {
      const when = item.when ?? '';
      for (const match of when.matchAll(/viewItem == ([\w.]+)/g)) {
        assert.ok(match[1] && contexts.includes(match[1]), `unknown viewItem in "${when}"`);
      }
      for (const match of when.matchAll(/viewItem =~ \/\^([\w.]+)\//g)) {
        assert.ok(match[1] && contexts.some((context) => context.startsWith(match[1] ?? '')), `no viewItem starts with ${match[1]}`);
      }
    }
  });

  it('uses only context keys that the constants name', () => {
    const known = new Set<string>([...Object.values(CONTEXT_KEYS), ...Object.values(VIEW_IDS), ...contributes.submenus.map((entry) => entry.id)]);
    const whens = [...Object.values(contributes.menus).flat(), ...contributes.viewsWelcome].map((item) => item.when ?? '');
    for (const when of whens) {
      // `config.historyKeeper.*` is a setting, not a context key, so a dot before the name skips it.
      for (const match of when.matchAll(/(?:^|[^\w.])(historyKeeper\.[\w.]+)/g)) {
        assert.ok(match[1] && known.has(match[1]), `unknown context key ${match[1]} in "${when}"`);
      }
    }
  });

  it('contributes both views, one per tree location', () => {
    assert.deepEqual(contributes.viewsContainers.activitybar.map((entry) => entry.id), [VIEW_CONTAINER_ID]);
    assert.deepEqual(contributes.views['explorer']?.map((entry) => entry.id), [VIEW_IDS.explorer]);
    assert.deepEqual(contributes.views[VIEW_CONTAINER_ID]?.map((entry) => entry.id), [VIEW_IDS.container]);
  });

  it('limits every view/title and view/item/context entry to the two History views', () => {
    const both = `view == ${VIEW_IDS.explorer} || view == ${VIEW_IDS.container}`;
    const prefix = `(${both}) && `;
    const offending: string[] = [];
    for (const menu of ['view/title', 'view/item/context']) {
      const items = contributes.menus[menu] ?? [];
      assert.ok(items.length > 0, `no ${menu} entries`);
      for (const item of items) {
        const when = item.when ?? '';
        const limited = when === both || (when.startsWith(prefix) && when.slice(prefix.length).trim() !== '');
        if (!limited) {
          offending.push(`${menu} ${item.command ?? item.submenu ?? '?'}: ${when === '' ? '(no when)' : when}`);
        }
      }
    }
    assert.deepEqual(offending, [], `when must be "${both}" or start with "${prefix}"`);
  });

  it('gives each view the same welcome texts, each shown only while the view is empty', () => {
    const textsOf = (view: string): string[] =>
      contributes.viewsWelcome.filter((entry) => entry.view === view).map((entry) => `${entry.when ?? ''} => ${entry.contents}`);
    const explorer = textsOf(VIEW_IDS.explorer);
    assert.ok(explorer.length > 0, 'no welcome text for the Explorer view');
    assert.deepEqual(textsOf(VIEW_IDS.container), explorer);
    for (const entry of contributes.viewsWelcome) {
      assert.match(entry.when ?? '', new RegExp(`^${CONTEXT_KEYS.treeEmpty.replace('.', '\\.')} && `), entry.contents);
    }
  });

  it('has a welcome text for every filter, and exactly one for each Current File and workspace state', () => {
    const whens = contributes.viewsWelcome.filter((entry) => entry.view === VIEW_IDS.explorer).map((entry) => entry.when ?? '');
    const filters: TreeFilterKind[] = ['currentFile', 'all', 'specificFile', 'deletedFiles'];
    for (const filter of filters) {
      assert.ok(whens.some((when) => when.includes(`${CONTEXT_KEYS.filter} == ${filter}`)), `no welcome text for ${filter}`);
    }
    const currentFile = whens.filter((when) => when.includes(`${CONTEXT_KEYS.filter} == currentFile`));
    assert.equal(currentFile.filter((when) => when.includes(`!${CONTEXT_KEYS.hasCurrentFile}`)).length, 1, 'Current File without a file');
    assert.equal(currentFile.filter((when) => when.includes(`&& ${CONTEXT_KEYS.hasCurrentFile}`)).length, 1, 'Current File with a file');
    const all = whens.filter((when) => when.includes(`${CONTEXT_KEYS.filter} == all`));
    assert.deepEqual(all.map((when) => /workbenchState (==|!=) empty/.exec(when)?.[1]).sort(), ['!=', '==']);
  });

  describe('tree.location', () => {
    const property = contributes.configuration.properties['historyKeeper.tree.location'];
    const viewWhen = (container: string): string | undefined => contributes.views[container]?.[0]?.when;

    it('defaults to historyKeeper, the same default as DEFAULT_SETTINGS', () => {
      assert.equal(property?.default, 'historyKeeper');
      assert.equal(DEFAULT_SETTINGS.treeLocation, 'historyKeeper');
    });

    it('lists historyKeeper first and explorer second', () => {
      assert.deepEqual(property?.enum, ['historyKeeper', 'explorer']);
    });

    it('describes each value: historyKeeper as the activity bar and the side bar, explorer as the Explorer', () => {
      const values = property?.enum ?? [];
      const descriptions = property?.enumDescriptions ?? [];
      assert.equal(descriptions.length, values.length, 'one description per value');
      const containerText = descriptions[values.indexOf('historyKeeper')] ?? '';
      const explorerText = descriptions[values.indexOf('explorer')] ?? '';
      assert.match(containerText, /activity bar/i);
      assert.match(containerText, /side bar/i);
      assert.match(explorerText, /Explorer/);
    });

    it('shows the Explorer view only when tree.location is explorer', () => {
      assert.equal(viewWhen('explorer'), 'config.historyKeeper.tree.location == explorer');
    });

    it('shows the container view for any tree.location but explorer, so an unknown value lands in the container', () => {
      assert.equal(viewWhen(VIEW_CONTAINER_ID), 'config.historyKeeper.tree.location != explorer');
    });
  });

  it('leaves Collapse All to createTreeView, since VS Code ignores showCollapseAll in contributes.views', () => {
    assert.equal(contributes.views['explorer']?.[0]?.showCollapseAll, undefined);
    assert.equal(contributes.views[VIEW_CONTAINER_ID]?.[0]?.showCollapseAll, undefined);
  });

  describe('commands on the version in the active editor', () => {
    const VERSION_COMMANDS = [COMMANDS.showCurrent, COMMANDS.compareToCurrent, COMMANDS.compareToPrevious];
    const whens = (menu: string, command: string): string[] =>
      (contributes.menus[menu] ?? []).filter((item) => item.command === command).map((item) => item.when ?? '');
    /** The regex of a `resourceFilename =~ /.../` clause, as VS Code reads it. */
    const filenamePattern = (when: string): RegExp => {
      const source = /resourceFilename =~ \/(.+)\/$/.exec(when)?.[1];
      assert.ok(source, `no resourceFilename regex in ${when}`);
      return new RegExp(source);
    };

    it('shows them in the palette for a historykeeper: document and for a version opened as a plain file', () => {
      for (const command of VERSION_COMMANDS) {
        const [when] = whens('commandPalette', command);
        assert.ok(when?.startsWith('resourceScheme == historykeeper || resourceScheme == file && resourceFilename =~ /'), `${command}: ${when}`);
      }
    });

    it('shows the editor title buttons for a version opened as a plain file too', () => {
      for (const command of [COMMANDS.showCurrent, COMMANDS.compareToCurrent]) {
        const [when] = whens('editor/title', command);
        assert.ok(when?.startsWith('resourceScheme == historykeeper || resourceScheme == file && resourceFilename =~ /'), `${command}: ${when}`);
      }
    });

    it('matches version file names and nothing else', () => {
      const [when] = whens('commandPalette', COMMANDS.showCurrent);
      const pattern = filenamePattern(when ?? '');
      for (const name of ['main_20261129120501.ts', 'a.test_20261129120501.ts', '.env_20261120090000.local', 'LICENSE_20261120090000', 'notes.v2_20261120090000.md']) {
        assert.ok(pattern.test(name), name);
      }
      for (const name of ['main.ts', 'main_2026112912050.ts', 'main_20261129120501.ts.meta.json', 'main_20261129120501.ts.tmp.x', 'main_202611291205011.ts']) {
        assert.ok(!pattern.test(name), name);
      }
    });

    it('uses one when clause for all three commands in both menus', () => {
      const all = [...VERSION_COMMANDS.flatMap((command) => whens('commandPalette', command)), ...whens('editor/title', COMMANDS.showCurrent), ...whens('editor/title', COMMANDS.compareToCurrent)];
      assert.equal(new Set(all).size, 1, all.join('\n'));
    });
  });

  it('contributes every setting with the default from DEFAULT_SETTINGS', () => {
    const properties = contributes.configuration.properties;
    const expected = Object.values(SETTING_KEYS).map((key) => `historyKeeper.${key}`);
    assert.deepEqual(Object.keys(properties).sort(), expected.sort());
    for (const [field, key] of Object.entries(SETTING_KEYS) as [keyof Settings, string][]) {
      assert.deepEqual(properties[`historyKeeper.${key}`]?.default, DEFAULT_SETTINGS[field], key);
    }
  });

  it('accepts every enum value that package.json offers', () => {
    for (const [field, key] of Object.entries(SETTING_KEYS) as [keyof Settings, string][]) {
      for (const value of contributes.configuration.properties[`historyKeeper.${key}`]?.enum ?? []) {
        const settings = parseSettings((asked) => (asked === key ? value : undefined));
        assert.equal(settings[field], value, `${key}: ${String(value)}`);
      }
    }
  });

  it('keeps the storage folder machine-scoped, so Settings Sync leaves it alone', () => {
    assert.equal(contributes.configuration.properties['historyKeeper.storage.folder']?.scope, 'machine');
  });

  describe('historyKeeper.mergeWindow', () => {
    const property = contributes.configuration.properties['historyKeeper.mergeWindow'] as
      | { type?: unknown; minimum?: unknown; default?: unknown; markdownDescription?: unknown }
      | undefined;

    it('is a whole number of seconds from 0, 5 by default', () => {
      assert.equal(property?.type, 'integer');
      assert.equal(property?.minimum, 0);
      assert.equal(property?.default, 5);
    });

    it('describes the window: the first and the end state, what is always kept, and 0', () => {
      assert.equal(
        property?.markdownDescription,
        'Seconds. While a file keeps changing, at most one version per window is kept, plus the first: the state at the end of each window. Applies to saves and to changes on disk. Checkpoints, originals, safety versions, notes and agent versions are always kept. `0` keeps every change.',
      );
    });
  });

  describe('dot files and the default excludes', () => {
    /** The schema fields these tests read. */
    interface SettingSchema {
      type?: unknown;
      items?: { type?: unknown };
      default?: unknown;
      markdownDescription?: unknown;
      description?: unknown;
    }

    /** The schema of `historyKeeper.<key>`, or undefined. */
    function schema(key: string): SettingSchema | undefined {
      return contributes.configuration.properties[`historyKeeper.${key}`] as SettingSchema | undefined;
    }

    /** The description of `historyKeeper.<key>`, Markdown or plain. */
    function descriptionOf(key: string): string {
      const property = schema(key);
      const text = property?.markdownDescription ?? property?.description;
      return typeof text === 'string' ? text : '';
    }

    /** The patterns `historyKeeper.exclude` had before the new defaults, in order. */
    const FIRST_SEVEN = ['**/.history/**', '**/.vscode/**', '**/node_modules/**', '**/typings/**', '**/out/**', '**/Code/User/**', '**/.git/**'];

    /** The typical generated files added to the default, in order. */
    const ADDED = [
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

    /** The exceptions to the dot rule, in order. */
    const DOT_EXCEPTIONS = ['**/.github/**', '**/.gitignore', '**/.gitattributes', '**/.editorconfig', '**/.env.example', '**/.prettierrc*', '**/.eslintrc*'];

    it('gives exclude the seven earlier patterns and then the 21 generated-file patterns, in order, 28 in all', () => {
      assert.deepEqual(schema('exclude')?.default, [...FIRST_SEVEN, ...ADDED]);
    });

    it('gives DEFAULT_SETTINGS.exclude the same 28 patterns, in the same order', () => {
      assert.deepEqual(DEFAULT_SETTINGS.exclude, [...FIRST_SEVEN, ...ADDED]);
      assert.deepEqual(DEFAULT_SETTINGS.exclude, schema('exclude')?.default);
    });

    it('lists each default exclude pattern once', () => {
      const patterns = DEFAULT_SETTINGS.exclude;
      assert.deepEqual(
        patterns.filter((pattern, index) => patterns.indexOf(pattern) !== index),
        [],
      );
    });

    it('contributes excludeDotFiles as a boolean, true by default, as DEFAULT_SETTINGS has it', () => {
      assert.equal(schema('excludeDotFiles')?.type, 'boolean');
      assert.equal(schema('excludeDotFiles')?.default, true);
      assert.equal(DEFAULT_SETTINGS.excludeDotFiles, true);
    });

    it('contributes includeDotFiles as an array of strings with the common config files by default, as DEFAULT_SETTINGS has it', () => {
      const property = schema('includeDotFiles');
      assert.equal(property?.type, 'array');
      assert.equal(property?.items?.type, 'string');
      assert.deepEqual(property?.default, DOT_EXCEPTIONS);
      assert.deepEqual(DEFAULT_SETTINGS.includeDotFiles, DOT_EXCEPTIONS);
    });

    it('describes excludeDotFiles and includeDotFiles', () => {
      assert.notEqual(descriptionOf('excludeDotFiles'), '', 'excludeDotFiles has no description');
      assert.notEqual(descriptionOf('includeDotFiles'), '', 'includeDotFiles has no description');
    });

    it('puts excludeDotFiles and then includeDotFiles right after exclude', () => {
      const keys = Object.keys(contributes.configuration.properties);
      const at = keys.indexOf('historyKeeper.exclude');
      assert.ok(at >= 0, 'no historyKeeper.exclude');
      assert.deepEqual(keys.slice(at, at + 3), ['historyKeeper.exclude', 'historyKeeper.excludeDotFiles', 'historyKeeper.includeDotFiles']);
    });

    it('names excludeDotFiles next to exclude in the description of watchOutsideFiles', () => {
      const text = descriptionOf('watchOutsideFiles');
      assert.match(text, /`exclude`/);
      assert.match(text, /`excludeDotFiles`/);
    });

    it('points from the description of exclude to excludeDotFiles', () => {
      assert.match(descriptionOf('exclude'), /`excludeDotFiles`/);
    });
  });

  it('pins @types/vscode to the engines floor', () => {
    assert.equal(manifest.engines.vscode, '^1.81.0');
    assert.equal(manifest.devDependencies['@types/vscode'], '~1.81.0');
  });
});

// A codicon in the activity bar is drawn from a 16-unit grid and looks smaller than the other icons there, so the
// view container uses an SVG file drawn on the full 24 x 24 box.
describe('package.json: activity bar icon', () => {
  const ACTIVITY_BAR_ICON = 'images/activitybar.svg';

  /** The `icon` of the one activity bar view container. */
  function containerIcon(): string | undefined {
    return contributes.viewsContainers.activitybar[0]?.icon;
  }

  it('gives the view container the icon file images/activitybar.svg, not a codicon', () => {
    assert.equal(containerIcon(), ACTIVITY_BAR_ICON);
  });

  it('points the view container icon to a file in the repo', () => {
    const icon = containerIcon() ?? '';
    assert.ok(existsSync(join(REPO_ROOT, icon)) && statSync(join(REPO_ROOT, icon)).isFile(), `no file ${icon} in the repo`);
  });

  it('ships the view container icon: .vscodeignore names it with a ! line', () => {
    const icon = containerIcon() ?? '';
    const allowed = readFileSync(join(REPO_ROOT, '.vscodeignore'), 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('!'))
      .map((line) => line.slice(1));
    assert.ok(allowed.includes(icon), `.vscodeignore has no !${icon} line: ${allowed.join(', ')}`);
  });

  it('draws the activity bar icon on a 24 x 24 viewBox', () => {
    const file = join(REPO_ROOT, ACTIVITY_BAR_ICON);
    assert.ok(existsSync(file), `no file ${ACTIVITY_BAR_ICON}`);
    const root = /<svg\b[^>]*>/.exec(readFileSync(file, 'utf8'))?.[0] ?? '';
    const viewBox = /\bviewBox\s*=\s*["']([^"']*)["']/.exec(root)?.[1] ?? '';
    assert.deepEqual(viewBox.trim().split(/[\s,]+/).map(Number), [0, 0, 24, 24], `viewBox "${viewBox}"`);
  });
});
