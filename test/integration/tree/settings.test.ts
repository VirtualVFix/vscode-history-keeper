// Settings the History view follows without Refresh: `dateLocale` for row labels and `tree.pageSize` for paging.
import * as assert from 'node:assert/strict';
import { env as vscodeEnv } from 'vscode';
import { resolveLocale } from '../../../src/core/rules/timeFormat';
import { versionTimeLabel } from '../../../src/core/tree/dateGroups';
import { setSetting } from '../storage/helpers';
import {
  cleanupTree,
  fixNow,
  freshSource,
  isGroupRow,
  labelText,
  localTime,
  rootRows,
  saveAt,
  saveVersions,
  setUpTree,
  showFile,
  versionPaths,
  versionRows,
  waitForRows,
  type TreeEnv,
} from './helpers';

describe('tree: settings', function () {
  this.timeout(30000);
  let env: TreeEnv;
  const now = localTime(2026, 11, 26, 10);
  // A Monday in the same week as `now`, so the label carries a weekday name that differs between locales.
  const monday = localTime(2026, 11, 23, 12, 5, 1);

  beforeEach(async () => {
    env = await setUpTree();
  });
  afterEach(cleanupTree);

  /** A fresh file with one version on `monday`, shown under Current File with the clock at `now`. */
  async function showMondayVersion(): Promise<void> {
    const source = freshSource(env.alpha.root, 'locale');
    await saveAt(env, source, monday);
    await fixNow(env.tree, now);
    await showFile(env.tree, source);
  }

  function onlyVersionLabel(rows: Parameters<typeof versionRows>[0]): string {
    const [row, ...rest] = versionRows(rows);
    assert.ok(row && rest.length === 0, 'expected one version row');
    return labelText(row.item);
  }

  it('relabels a version row when dateLocale changes from en-US to de-DE', async () => {
    const { tree } = env;
    await setSetting('dateLocale', 'en-US');
    await showMondayVersion();
    const english = onlyVersionLabel(await tree.rows());
    assert.equal(english, versionTimeLabel(monday, now, 'en-US'));

    await setSetting('dateLocale', 'de-DE');

    const german = versionTimeLabel(monday, now, 'de-DE');
    assert.notEqual(german, english, 'the two locales give the same label, so this test proves nothing');
    await waitForRows(tree, (rows) => versionRows(rows).length === 1 && onlyVersionLabel(rows) === german, `the label ${german}`);
  });

  it("labels a version row in VS Code's language when dateLocale is empty", async () => {
    const { tree } = env;
    await setSetting('dateLocale', '');
    await showMondayVersion();

    assert.equal(onlyVersionLabel(await tree.rows()), versionTimeLabel(monday, now, resolveLocale('', vscodeEnv.language)));
  });

  it('keeps the group labels in English with another dateLocale', async () => {
    const { tree } = env;
    await setSetting('dateLocale', 'de-DE');
    await showMondayVersion();

    const groups = rootRows(await tree.rows()).filter(isGroupRow);
    assert.deepEqual(
      groups.map((row) => labelText(row.item)),
      ['This week'],
    );
  });

  it('re-pages the rows when tree.pageSize changes', async () => {
    const { tree } = env;
    await setSetting('tree.pageSize', 2);
    const source = freshSource(env.alpha.root, 'pagesize');
    const versions = await saveVersions(env, source, 5);
    await showFile(tree, source);
    assert.equal(versionPaths(await tree.rows()).length, 2);

    await setSetting('tree.pageSize', 4);

    const expected = versions.slice(0, 4).map((version) => version.versionPath);
    await waitForRows(tree, (rows) => JSON.stringify(versionPaths(rows)) === JSON.stringify(expected), 'the four newest versions');
  });
});
