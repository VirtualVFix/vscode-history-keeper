// Date groups end to end: versions saved at fixed local times land in Today, Yesterday, This week (from Monday), This
// month and Older as the view's clock sees them, including a Monday and the week a month starts in.
import * as assert from 'node:assert/strict';
import type { DateGroup } from '../../../src/core/tree/nodes';
import { cleanupTree, fixNow, freshSource, isGroupRow, labelText, localTime, rootRows, saveAt, setUpTree, showFile, versionPaths, type TreeEnv } from './helpers';

describe('tree: date groups', function () {
  this.timeout(30000);
  let env: TreeEnv;

  beforeEach(async () => {
    env = await setUpTree();
  });
  afterEach(cleanupTree);

  /**
   * Saves one version of a fresh file per entry of `times`, fixes the clock at `now`, shows the file, and returns
   * each group with the version paths under it, in view order, plus the version path saved for each name.
   */
  async function groupsAt(
    now: number,
    times: Readonly<Record<string, number>>,
  ): Promise<{ groups: [DateGroup, string[]][]; paths: Record<string, string>; labels: string[] }> {
    const source = freshSource(env.alpha.root, 'groups');
    const paths: Record<string, string> = {};
    for (const [name, time] of Object.entries(times)) {
      paths[name] = (await saveAt(env, source, time)).versionPath;
    }
    await fixNow(env.tree, now);
    await showFile(env.tree, source);
    const groupRows = rootRows(await env.tree.rows()).filter(isGroupRow);
    return {
      groups: groupRows.map((row) => [row.node.group, versionPaths([row])]),
      paths,
      labels: groupRows.map((row) => labelText(row.item)),
    };
  }

  function path(paths: Record<string, string>, name: string): string {
    const found = paths[name];
    assert.ok(found, `no version saved for ${name}`);
    return found;
  }

  it('on a Monday puts Monday in Today, Sunday in Yesterday, the Friday before in This month and October in Older, with no This week group', async () => {
    const { groups, paths } = await groupsAt(localTime(2026, 11, 23, 10), {
      monday: localTime(2026, 11, 23, 9),
      sunday: localTime(2026, 11, 22, 12),
      friday: localTime(2026, 11, 20, 12),
      october: localTime(2026, 10, 30, 12),
    });

    assert.deepEqual(groups, [
      ['today', [path(paths, 'monday')]],
      ['yesterday', [path(paths, 'sunday')]],
      ['thisMonth', [path(paths, 'friday')]],
      ['older', [path(paths, 'october')]],
    ]);
  });

  it('on a Thursday puts Monday 00:00 and Tuesday in This week and the Sunday before in This month', async () => {
    const { groups, paths } = await groupsAt(localTime(2026, 11, 26, 10), {
      thursday: localTime(2026, 11, 26, 8),
      wednesday: localTime(2026, 11, 25, 18),
      tuesday: localTime(2026, 11, 24, 12),
      mondayMidnight: localTime(2026, 11, 23, 0, 0, 0),
      sundayLate: localTime(2026, 11, 22, 23, 59, 59),
    });

    assert.deepEqual(groups, [
      ['today', [path(paths, 'thursday')]],
      ['yesterday', [path(paths, 'wednesday')]],
      ['thisWeek', [path(paths, 'tuesday'), path(paths, 'mondayMidnight')]],
      ['thisMonth', [path(paths, 'sundayLate')]],
    ]);
  });

  it('on Tuesday the 1st puts 00:00 in Today, Monday the 30th in Yesterday and Sunday the 29th in Older', async () => {
    const { groups, paths } = await groupsAt(localTime(2026, 12, 1, 10), {
      firstMidnight: localTime(2026, 12, 1, 0, 0, 0),
      monday: localTime(2026, 11, 30, 12),
      sunday: localTime(2026, 11, 29, 12),
    });

    assert.deepEqual(groups, [
      ['today', [path(paths, 'firstMidnight')]],
      ['yesterday', [path(paths, 'monday')]],
      ['older', [path(paths, 'sunday')]],
    ]);
  });

  it('in the week a month starts, puts the days of the week before the 1st in This week, not Older', async () => {
    const { groups, paths } = await groupsAt(localTime(2026, 12, 3, 10), {
      wednesday: localTime(2026, 12, 2, 12),
      tuesdayFirst: localTime(2026, 12, 1, 12),
      mondayThirtieth: localTime(2026, 11, 30, 12),
      sunday: localTime(2026, 11, 29, 12),
    });

    assert.deepEqual(groups, [
      ['yesterday', [path(paths, 'wednesday')]],
      ['thisWeek', [path(paths, 'tuesdayFirst'), path(paths, 'mondayThirtieth')]],
      ['older', [path(paths, 'sunday')]],
    ]);
  });

  it('labels the groups Today, Yesterday, This week, This month and Older, in that order', async () => {
    const { labels } = await groupsAt(localTime(2026, 11, 26, 10), {
      today: localTime(2026, 11, 26, 9),
      yesterday: localTime(2026, 11, 25, 9),
      thisWeek: localTime(2026, 11, 23, 9),
      thisMonth: localTime(2026, 11, 2, 9),
      older: localTime(2026, 10, 1, 9),
    });

    assert.deepEqual(labels, ['Today', 'Yesterday', 'This week', 'This month', 'Older']);
  });
});
