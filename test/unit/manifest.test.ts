// Keeps package.json, src/constants.ts and the settings types in step.
import * as assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { COMMANDS, CONTEXT_KEYS, HOOK_COMMANDS, METRICS_COMMANDS, TREE_COMMANDS, TREE_ITEM_CONTEXT, VIEW_CONTAINER_ID, VIEW_IDS } from '../../src/constants';
import { parseSettings, SETTING_KEYS } from '../../src/core/settings';
import { DEFAULT_SETTINGS, type Settings, type TreeFilterKind } from '../../src/model';

interface MenuItem {
  command?: string;
  submenu?: string;
  when?: string;
  group?: string;
}

interface Manifest {
  engines: { vscode: string };
  devDependencies: Record<string, string>;
  contributes: {
    commands: { command: string; title?: string; category?: string; icon?: string }[];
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

/** The metrics page's command. */
const SHOW_METRICS = COMMANDS.showMetrics;
/** The `when` term that shows Show Metrics only while metrics are on. */
const METRICS_ON = 'config.historyKeeper.metrics.enabled';

/** Every command `package.json` should contribute. */
const ALL_COMMANDS: readonly string[] = Object.values(COMMANDS);

/** The commands the spec lists for the Command Palette, plus Save Checkpoint and Show Metrics. Every other command is internal. */
const PUBLIC_COMMANDS: readonly string[] = [
  SHOW_METRICS,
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
    assert.deepEqual([...contributed].sort(), [...ALL_COMMANDS].sort());
    for (const entry of contributes.commands) {
      assert.equal(entry.category, 'History', entry.command);
    }
  });

  it('splits the commands between sections B, C and metrics with none left over', () => {
    assert.deepEqual([...HOOK_COMMANDS, ...TREE_COMMANDS, ...METRICS_COMMANDS].sort(), Object.values(COMMANDS).sort());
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

  describe('historyKeeper.maxVersionsPerFile', () => {
    const property = contributes.configuration.properties['historyKeeper.maxVersionsPerFile'] as
      | { type?: unknown; minimum?: unknown; default?: unknown }
      | undefined;

    it('is a whole number from 0, 100 by default', () => {
      assert.equal(property?.type, 'integer');
      assert.equal(property?.minimum, 0);
      assert.equal(property?.default, 100);
    });

    it('gives DEFAULT_SETTINGS.maxVersionsPerFile the same default, 100', () => {
      assert.equal(DEFAULT_SETTINGS.maxVersionsPerFile, 100);
    });
  });

  // The storage limit: a size per project, 0 for no limit, and the order a trim removes versions in. The schema, the
  // defaults and the parser must agree, so a value the Settings editor offers is one the extension reads as written.
  describe('historyKeeper.storage.maxSizeMB and historyKeeper.storage.trimOrder', () => {
    /** The schema fields these tests read. */
    interface LimitSchema {
      type?: unknown;
      minimum?: unknown;
      default?: unknown;
      enum?: unknown[];
      enumDescriptions?: unknown[];
      markdownDescription?: unknown;
      description?: unknown;
    }

    const maxSize = contributes.configuration.properties['historyKeeper.storage.maxSizeMB'] as LimitSchema | undefined;
    const trimOrder = contributes.configuration.properties['historyKeeper.storage.trimOrder'] as LimitSchema | undefined;

    /** The description of a schema, Markdown or plain. */
    function textOf(schema: LimitSchema | undefined): string {
      const text = schema?.markdownDescription ?? schema?.description;
      return typeof text === 'string' ? text : '';
    }

    /** The settings read with only `historyKeeper.<key>` set to `value`. */
    function parsedWith(key: string, value: unknown): Settings {
      return parseSettings((asked) => (asked === key ? value : undefined));
    }

    it('contributes storage.maxSizeMB as a number from 0, 100 by default', () => {
      assert.equal(maxSize?.type, 'number');
      assert.equal(maxSize?.minimum, 0);
      assert.equal(maxSize?.default, 100);
    });

    it('gives DEFAULT_SETTINGS.storageMaxSizeMB the default package.json gives', () => {
      assert.equal(DEFAULT_SETTINGS.storageMaxSizeMB, maxSize?.default);
    });

    it('reads the minimum of storage.maxSizeMB as written and falls back below it, as the schema allows', () => {
      assert.equal(parsedWith('storage.maxSizeMB', maxSize?.minimum).storageMaxSizeMB, 0);
      assert.equal(parsedWith('storage.maxSizeMB', -1).storageMaxSizeMB, DEFAULT_SETTINGS.storageMaxSizeMB);
    });

    it('says in the description of storage.maxSizeMB that 0 means no limit', () => {
      const text = textOf(maxSize);
      assert.match(text, /`0`/);
      assert.match(text, /\bno limit\b/i);
    });

    it('contributes storage.trimOrder as a string with the values oldestVersions, newestVersions and oldestFiles, in that order', () => {
      assert.equal(trimOrder?.type, 'string');
      assert.deepEqual(trimOrder?.enum, ['oldestVersions', 'newestVersions', 'oldestFiles']);
    });

    it('gives storage.trimOrder the default oldestVersions, as DEFAULT_SETTINGS has it', () => {
      assert.equal(trimOrder?.default, 'oldestVersions');
      assert.equal(DEFAULT_SETTINGS.storageTrimOrder, trimOrder?.default);
    });

    it('describes each value of storage.trimOrder', () => {
      const descriptions = trimOrder?.enumDescriptions ?? [];
      assert.equal(descriptions.length, (trimOrder?.enum ?? []).length, 'one description per value');
      for (const description of descriptions) {
        assert.ok(typeof description === 'string' && description.trim() !== '', `empty description: ${String(description)}`);
      }
    });

    it('reads every value storage.trimOrder offers as written', () => {
      for (const value of trimOrder?.enum ?? []) {
        assert.equal(parsedWith('storage.trimOrder', value).storageTrimOrder, value);
      }
    });

    it('describes both settings', () => {
      assert.notEqual(textOf(maxSize), '', 'storage.maxSizeMB has no description');
      assert.notEqual(textOf(trimOrder), '', 'storage.trimOrder has no description');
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

    /** The exceptions to the dot rule, in order. */
    const DOT_EXCEPTIONS = ['**/.github/**', '**/.gitignore', '**/.gitattributes', '**/.editorconfig', '**/.env.example', '**/.prettierrc*', '**/.eslintrc*'];

    // The default list moved into the code as the built-in excludes, always applied (test/unit/rules/builtInExcludeList.test.ts
    // pins it). The setting holds only what the user adds on top, and the `!` entries that take files back.
    it('gives exclude the default [], since the built-in list is applied whatever the setting holds', () => {
      assert.deepEqual(schema('exclude')?.default, []);
    });

    it('gives DEFAULT_SETTINGS.exclude the same default, []', () => {
      assert.deepEqual(DEFAULT_SETTINGS.exclude, []);
      assert.deepEqual(DEFAULT_SETTINGS.exclude, schema('exclude')?.default);
    });

    it('says in the description of exclude that a built-in list is always applied', () => {
      assert.match(descriptionOf('exclude'), /\bbuilt-in\b/i);
    });

    it('says in the description of exclude that an entry starting with ! takes files back, with an example in a code span', () => {
      const text = descriptionOf('exclude');
      assert.match(text, /`![^`]+`/, 'no `!pattern` example in the description of exclude');
      assert.match(text, /\bback\b/i, 'the description of exclude does not say that ! takes files back');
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

// The metrics page: off by default, and its command shows in the palette and the History views' title bar only while
// the setting is on.
describe('package.json: metrics', () => {
  const property = contributes.configuration.properties['historyKeeper.metrics.enabled'] as
    | { type?: unknown; default?: unknown; scope?: unknown }
    | undefined;
  const command = contributes.commands.find((entry) => entry.command === SHOW_METRICS);
  const entriesIn = (menu: string): MenuItem[] => (contributes.menus[menu] ?? []).filter((item) => item.command === SHOW_METRICS);
  /** The `&&` terms of a `when` clause, trimmed. */
  const termsOf = (when: string | undefined): string[] => (when ?? '').split('&&').map((term) => term.trim());

  it('contributes historyKeeper.metrics.enabled as a boolean, false by default', () => {
    assert.ok(property, 'no historyKeeper.metrics.enabled setting');
    assert.equal(property.type, 'boolean');
    assert.equal(property.default, false);
  });

  it('keys the metricsEnabled field to historyKeeper.metrics.enabled', () => {
    assert.equal(SETTING_KEYS.metricsEnabled, 'metrics.enabled');
    assert.equal(DEFAULT_SETTINGS.metricsEnabled, false);
  });

  it('contributes historyKeeper.showMetrics titled Show Metrics in the History category', () => {
    assert.ok(command, `no command ${SHOW_METRICS}`);
    assert.equal(command.title, 'Show Metrics');
    assert.equal(command.category, 'History');
  });

  it('gives Show Metrics the dashboard icon, which VS Code 1.81 has', () => {
    assert.equal(command?.icon, '$(dashboard)');
  });

  it('shows Show Metrics in the Command Palette only while metrics are on', () => {
    const entries = entriesIn('commandPalette');
    assert.equal(entries.length, 1, 'one commandPalette entry');
    const terms = termsOf(entries[0]?.when);
    assert.ok(terms.includes(METRICS_ON), `when "${entries[0]?.when ?? ''}" lacks ${METRICS_ON}`);
  });

  it('puts Show Metrics in the title bar of both History views, only while metrics are on', () => {
    const entries = entriesIn('view/title');
    assert.equal(entries.length, 1, 'one view/title entry for both views');
    assert.equal(entries[0]?.when, `(view == ${VIEW_IDS.explorer} || view == ${VIEW_IDS.container}) && ${METRICS_ON}`);
  });

  it('puts Show Metrics in the navigation group of the view title, after Filter and Refresh', () => {
    assert.equal(entriesIn('view/title')[0]?.group, 'navigation@3');
  });

  it('never negates the metrics term in a when clause of Show Metrics', () => {
    for (const item of [...entriesIn('commandPalette'), ...entriesIn('view/title')]) {
      assert.doesNotMatch(item.when ?? '', /!\s*config\.historyKeeper\.metrics\.enabled/, item.when);
    }
  });
});

// HK-79: in Restricted Mode VS Code ignores the workspace values of the settings listed under restrictedConfigurations.
// The four limits decide what history a trim deletes, so a cloned repo's .vscode/settings.json must not set them before
// the user trusts the folder.
describe('package.json: Restricted Mode', () => {
  /** The settings whose workspace values Restricted Mode ignores. */
  const RESTRICTED = ['historyKeeper.daysLimit', 'historyKeeper.maxVersionsPerFile', 'historyKeeper.storage.maxSizeMB', 'historyKeeper.storage.trimOrder'];

  /** `capabilities.untrustedWorkspaces` as package.json has it, or undefined. */
  function untrusted(): Record<string, unknown> | undefined {
    const capabilities = (manifest as unknown as { capabilities?: { untrustedWorkspaces?: unknown } }).capabilities;
    const value = capabilities?.untrustedWorkspaces;
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
  }

  it('HK-79: supports untrusted workspaces in part, as limited', () => {
    assert.equal(untrusted()?.['supported'], 'limited');
  });

  it('HK-79: lists exactly the four limit settings as restricted configurations', () => {
    const listed = untrusted()?.['restrictedConfigurations'];
    assert.ok(Array.isArray(listed), `restrictedConfigurations is ${JSON.stringify(listed)}`);
    assert.deepEqual([...(listed as unknown[])].sort(), [...RESTRICTED].sort());
  });

  it('HK-79: lists each restricted configuration once', () => {
    const listed = untrusted()?.['restrictedConfigurations'];
    const items = Array.isArray(listed) ? (listed as unknown[]) : [];
    assert.deepEqual(
      items.filter((item, index) => items.indexOf(item) !== index),
      [],
    );
  });

  it('HK-79: names only settings that package.json contributes as restricted configurations', () => {
    const listed = untrusted()?.['restrictedConfigurations'];
    const items = Array.isArray(listed) ? (listed as unknown[]) : [];
    const properties = Object.keys(contributes.configuration.properties);
    assert.deepEqual(
      items.filter((item) => typeof item !== 'string' || !properties.includes(item)),
      [],
    );
  });

  it('HK-79: says in a description why the extension is limited in Restricted Mode', () => {
    const description = untrusted()?.['description'];
    assert.equal(typeof description, 'string', `description is ${JSON.stringify(description)}`);
    assert.notEqual(String(description).trim(), '');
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
