// What each History view row looks like. Wording the designer may tune is checked by the facts it holds, not word for word.
import * as assert from 'node:assert/strict';
import { COMMANDS, TREE_ITEM_CONTEXT } from '../../../src/constants';
import { DATE_GROUPS, dateGroupLabel, fullTimeText, versionTimeLabel } from '../../../src/core/tree/dateGroups';
import { nodeId, type FileNode, type GroupNode, type ProjectNode, type ShowMoreNode, type TreeNode, type VersionNode } from '../../../src/core/tree/nodes';
import { AGENT_ICON_COLOR, KIND_ICONS, rowFor, type RowEnv } from '../../../src/core/tree/rows';
import { VERSION_KINDS, type VersionKind } from '../../../src/model';
import { ALPHA, P, local, version, type VersionExtra } from './helpers';

/** Thursday 17 December 2026, 15:00. */
const NOW = local(2026, 12, 17, 15);
const SOURCE = '/p/src/main.ts';
const TIME = local(2026, 12, 17, 12, 5, 1);
const ENV: RowEnv = { filter: { kind: 'all' }, now: NOW, locale: 'en-GB' };

/** A version row of `SOURCE` at `TIME`. */
function versionNode(extra: VersionExtra = {}, deleted = false, time = TIME): VersionNode {
  return { kind: 'version', version: version(SOURCE, time, extra), deleted };
}

/** The label each non-save kind shows when there's no note. */
const KIND_LABELS: Readonly<Record<Exclude<VersionKind, 'save'>, string>> = {
  original: 'Original',
  disk: 'Changed on disk',
  beforeRestore: 'Before restore',
  checkpoint: 'Checkpoint',
};

describe('rowFor', () => {
  describe('a version row', () => {
    it('is labelled with the version time for its date group', () => {
      assert.equal(rowFor(versionNode(), ENV).label, versionTimeLabel(TIME, NOW, 'en-GB'));
    });

    it('is labelled with the date for an older version', () => {
      const time = local(2026, 11, 29, 12, 5, 1);
      assert.equal(rowFor(versionNode({}, false, time), ENV).label, versionTimeLabel(time, NOW, 'en-GB'));
    });

    it('describes a save without a note with nothing', () => {
      const row = rowFor(versionNode({ kind: 'save' }), ENV);
      assert.ok(row.description === undefined || row.description === '', String(row.description));
    });

    for (const [kind, label] of Object.entries(KIND_LABELS) as [Exclude<VersionKind, 'save'>, string][]) {
      it(`describes a ${kind} version without a note as ${label}`, () => {
        assert.equal(rowFor(versionNode({ kind }), ENV).description, label);
      });
    }

    it('describes a version with its note', () => {
      assert.equal(rowFor(versionNode({ kind: 'checkpoint', note: 'before the refactor' }), ENV).description, 'before the refactor');
    });

    it('describes a save with a note by its note', () => {
      assert.equal(rowFor(versionNode({ kind: 'save', note: 'wip' }), ENV).description, 'wip');
    });

    it('keeps a unicode note as it is', () => {
      assert.equal(rowFor(versionNode({ kind: 'checkpoint', note: 'до рефакторинга ✓' }), ENV).description, 'до рефакторинга ✓');
    });

    for (const kind of VERSION_KINDS) {
      it(`shows the ${kind} icon for a ${kind} version`, () => {
        assert.equal(rowFor(versionNode({ kind }), ENV).icon, KIND_ICONS[kind]);
      });
    }

    it('gives every kind its own icon', () => {
      assert.equal(new Set(Object.values(KIND_ICONS)).size, VERSION_KINDS.length);
    });

    it('colors the icon of a version an agent wrote', () => {
      assert.equal(rowFor(versionNode({ kind: 'checkpoint', source: 'agent' }), ENV).iconColor, AGENT_ICON_COLOR);
    });

    it('leaves the icon of a version the user made in the text color', () => {
      assert.equal(rowFor(versionNode({ kind: 'checkpoint' }), ENV).iconColor, undefined);
    });

    it('names the time, the kind, the note and the agent to a screen reader', () => {
      const row = rowFor(versionNode({ kind: 'checkpoint', note: 'before the refactor', source: 'agent' }), ENV);
      const aria = row.ariaLabel ?? '';
      assert.ok(aria.includes(row.label), aria);
      assert.ok(aria.includes('Checkpoint'), aria);
      assert.ok(aria.includes('before the refactor'), aria);
      assert.match(aria, /agent/i);
    });

    it('names the time and the kind of a version the user made to a screen reader, without an agent', () => {
      const row = rowFor(versionNode({ kind: 'checkpoint' }), ENV);
      const aria = row.ariaLabel ?? '';
      assert.ok(aria.includes(row.label), aria);
      assert.ok(aria.includes('Checkpoint'), aria);
      assert.doesNotMatch(aria, /agent/i);
    });

    it('calls a plain save a save to a screen reader', () => {
      assert.match(rowFor(versionNode({ kind: 'save' }), ENV).ariaLabel ?? '', /Save/);
    });

    it('has the version context for a version the user made', () => {
      assert.equal(rowFor(versionNode(), ENV).contextValue, TREE_ITEM_CONTEXT.version);
    });

    it('has the agent version context for a version an agent wrote', () => {
      assert.equal(rowFor(versionNode({ kind: 'checkpoint', source: 'agent' }), ENV).contextValue, TREE_ITEM_CONTEXT.versionAgent);
    });

    it('does not expand', () => {
      assert.equal(rowFor(versionNode(), ENV).collapsible, 'none');
    });

    it('has no resource path', () => {
      assert.equal(rowFor(versionNode(), ENV).resourcePath, undefined);
    });

    it('shows the full time in the tooltip', () => {
      const tooltip = rowFor(versionNode(), ENV).tooltip ?? '';
      assert.ok(tooltip.includes(fullTimeText(TIME, 'en-GB')), tooltip);
    });

    for (const [kind, label] of Object.entries(KIND_LABELS) as [Exclude<VersionKind, 'save'>, string][]) {
      it(`names the ${kind} kind in the tooltip`, () => {
        const tooltip = rowFor(versionNode({ kind, note: 'a note' }), ENV).tooltip ?? '';
        assert.ok(tooltip.includes(label), tooltip);
      });
    }

    it('says in the tooltip that an agent wrote the version', () => {
      const tooltip = rowFor(versionNode({ kind: 'checkpoint', source: 'agent' }), ENV).tooltip ?? '';
      assert.match(tooltip, /agent/i);
    });

    it('does not mention an agent in the tooltip of a version the user made', () => {
      const tooltip = rowFor(versionNode({ kind: 'checkpoint' }), ENV).tooltip ?? '';
      assert.doesNotMatch(tooltip, /agent/i);
    });

    it('shows the note in the tooltip', () => {
      const tooltip = rowFor(versionNode({ kind: 'checkpoint', note: 'before the refactor' }), ENV).tooltip ?? '';
      assert.ok(tooltip.includes('before the refactor'), tooltip);
    });

    it('shows the source path in the tooltip', () => {
      const tooltip = rowFor(versionNode(), ENV).tooltip ?? '';
      assert.ok(tooltip.includes(SOURCE), tooltip);
    });

    it('compares with the current file on click, passing only the row', () => {
      const node = versionNode();
      const command = rowFor(node, ENV).command;
      assert.ok(command !== undefined);
      assert.equal(command.command, COMMANDS.compareToCurrent);
      assert.equal(command.arguments.length, 1);
      assert.equal(command.arguments[0], node);
    });

    it('compares with the current file on click under Current File', () => {
      const command = rowFor(versionNode(), { ...ENV, filter: { kind: 'currentFile' } }).command;
      assert.equal(command?.command, COMMANDS.compareToCurrent);
    });

    it('compares with the current file on click under Specific File', () => {
      const command = rowFor(versionNode(), { ...ENV, filter: { kind: 'specificFile', pattern: '*.ts' } }).command;
      assert.equal(command?.command, COMMANDS.compareToCurrent);
    });

    it('opens the version on click when its source is deleted', () => {
      const node = versionNode({}, true);
      const command = rowFor(node, ENV).command;
      assert.ok(command !== undefined);
      assert.equal(command.command, COMMANDS.open);
      assert.deepEqual(command.arguments, [node]);
      assert.equal(command.arguments[0], node);
    });

    it('opens the version on click under Deleted Files', () => {
      const node = versionNode();
      const command = rowFor(node, { ...ENV, filter: { kind: 'deletedFiles' } }).command;
      assert.ok(command !== undefined);
      assert.equal(command.command, COMMANDS.open);
      assert.equal(command.arguments[0], node);
    });

    it('gives its click a title', () => {
      assert.ok((rowFor(versionNode(), ENV).command?.title ?? '').length > 0);
    });
  });

  describe('a file row', () => {
    function fileNode(sourcePath: string, deleted = false): FileNode {
      return { kind: 'file', sourcePath, deleted, project: P, versionCount: 3 };
    }

    it('is labelled with the base name', () => {
      assert.equal(rowFor(fileNode('/p/src/core/model.ts'), ENV).label, 'model.ts');
    });

    it('is described with its folder relative to the project', () => {
      assert.equal(rowFor(fileNode('/p/src/core/model.ts'), ENV).description, 'src/core');
    });

    it('has no folder description at the project root', () => {
      const row = rowFor(fileNode('/p/README.md'), ENV);
      assert.ok(row.description === undefined || row.description === '', String(row.description));
    });

    it('says a deleted file is deleted after its folder', () => {
      assert.equal(rowFor(fileNode('/p/src/core/model.ts', true), ENV).description, 'src/core · deleted');
    });

    it('says a deleted file at the project root is deleted', () => {
      assert.equal(rowFor(fileNode('/p/README.md', true), ENV).description, 'deleted');
    });

    it('does not repeat deleted on each row under Deleted Files', () => {
      assert.equal(rowFor(fileNode('/p/src/core/model.ts', true), { ...ENV, filter: { kind: 'deletedFiles' } }).description, 'src/core');
    });

    it('shows the path and the version count in the tooltip', () => {
      const tooltip = rowFor(fileNode('/p/src/main.ts'), ENV).tooltip ?? '';
      assert.ok(tooltip.includes('/p/src/main.ts'), tooltip);
      assert.ok(tooltip.includes('3 versions'), tooltip);
      assert.doesNotMatch(tooltip, /deleted/i);
    });

    it('counts a single version in the singular', () => {
      const node: FileNode = { kind: 'file', sourcePath: '/p/a.ts', deleted: false, project: P, versionCount: 1 };
      assert.ok((rowFor(node, ENV).tooltip ?? '').includes('1 version'), rowFor(node, ENV).tooltip);
    });

    it('says in the tooltip that a deleted file is deleted, under every filter', () => {
      const tooltip = rowFor(fileNode('/p/src/main.ts', true), { ...ENV, filter: { kind: 'deletedFiles' } }).tooltip ?? '';
      assert.match(tooltip, /deleted/i);
    });

    it('uses its project for the relative folder', () => {
      const node: FileNode = { kind: 'file', sourcePath: '/w/alpha/lib/a.ts', deleted: false, project: ALPHA, versionCount: 1 };
      assert.equal(rowFor(node, ENV).description, 'lib');
    });

    it('keeps unicode in the label', () => {
      assert.equal(rowFor(fileNode('/p/docs/заметки ü.md'), ENV).label, 'заметки ü.md');
    });

    it('takes the file icon from the source path', () => {
      const row = rowFor(fileNode('/p/src/main.ts'), ENV);
      assert.equal(row.resourcePath, '/p/src/main.ts');
      assert.equal(row.icon, undefined);
    });

    it('has the file context for an existing file', () => {
      assert.equal(rowFor(fileNode('/p/src/main.ts'), ENV).contextValue, TREE_ITEM_CONTEXT.file);
    });

    it('has the deleted file context for a deleted file', () => {
      assert.equal(rowFor(fileNode('/p/src/main.ts', true), ENV).contextValue, TREE_ITEM_CONTEXT.deletedFile);
    });

    it('starts collapsed', () => {
      assert.equal(rowFor(fileNode('/p/src/main.ts'), ENV).collapsible, 'collapsed');
    });

    it('runs nothing on click', () => {
      assert.equal(rowFor(fileNode('/p/src/main.ts'), ENV).command, undefined);
    });
  });

  describe('a group row', () => {
    for (const group of DATE_GROUPS) {
      it(`is labelled with the ${group} group label`, () => {
        const node: GroupNode = { kind: 'group', group, scope: P.root };
        assert.equal(rowFor(node, ENV).label, dateGroupLabel(group));
      });
    }

    it('has the date group context', () => {
      const node: GroupNode = { kind: 'group', group: 'today', scope: '' };
      assert.equal(rowFor(node, ENV).contextValue, TREE_ITEM_CONTEXT.dateGroup);
    });

    it('starts expanded', () => {
      const node: GroupNode = { kind: 'group', group: 'today', scope: '' };
      assert.equal(rowFor(node, ENV).collapsible, 'expanded');
    });
  });

  describe('a project row', () => {
    const node: ProjectNode = { kind: 'project', project: ALPHA };

    it('is labelled with the project name', () => {
      assert.equal(rowFor(node, ENV).label, 'alpha');
    });

    it('shows its root in the tooltip', () => {
      assert.equal(rowFor(node, ENV).tooltip, ALPHA.root);
    });

    it('has the project context', () => {
      assert.equal(rowFor(node, ENV).contextValue, TREE_ITEM_CONTEXT.project);
    });

    it('starts expanded', () => {
      assert.equal(rowFor(node, ENV).collapsible, 'expanded');
    });
  });

  describe('a Show More row', () => {
    const node: ShowMoreNode = { kind: 'showMore', sourcePath: SOURCE, hidden: 4 };

    it('is labelled Show more', () => {
      assert.equal(rowFor(node, ENV).label, 'Show more');
    });

    it('is described with how many older versions are hidden', () => {
      assert.equal(rowFor(node, ENV).description, '4 older versions');
    });

    it('counts a single hidden version in the singular', () => {
      assert.equal(rowFor({ ...node, hidden: 1 }, ENV).description, '1 older version');
    });

    it('has the Show More context', () => {
      assert.equal(rowFor(node, ENV).contextValue, TREE_ITEM_CONTEXT.showMore);
    });

    it('does not expand', () => {
      assert.equal(rowFor(node, ENV).collapsible, 'none');
    });

    it('runs Show More with the row on click', () => {
      const command = rowFor(node, ENV).command;
      assert.ok(command !== undefined);
      assert.equal(command.command, COMMANDS.showMore);
      assert.equal(command.arguments.length, 1);
      assert.equal(command.arguments[0], node);
    });
  });

  it('gives every kind of row the node id as its id', () => {
    const nodes: TreeNode[] = [
      versionNode(),
      { kind: 'file', sourcePath: SOURCE, deleted: false, project: P, versionCount: 1 },
      { kind: 'group', group: 'yesterday', scope: P.root },
      { kind: 'project', project: P },
      { kind: 'showMore', sourcePath: SOURCE, hidden: 2 },
    ];
    for (const node of nodes) {
      assert.equal(rowFor(node, ENV).id, nodeId(node), node.kind);
    }
  });
});
