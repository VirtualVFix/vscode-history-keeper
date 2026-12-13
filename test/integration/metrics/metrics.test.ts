// The metrics page: Show Metrics shows only while `historyKeeper.metrics.enabled` is on, the page reports the window's
// saves, skips and write times and counts the storage, turning the setting off closes it, and nothing is measured
// while it is off.
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as nodePath from 'node:path';
import { commands, ConfigurationTarget, Range, TabInputWebview, Uri, ViewColumn, window, workspace } from 'vscode';
import type { HistoryStore } from '../../../src/contracts';
import { formatTimestamp } from '../../../src/core/storage/names';
import type { MetricsPanelTestHooks } from '../../../src/metrics';
import { Cleanup, closeAllEditors, editAndSave, sleep, versionsOf } from '../hooks/helpers';
import { hooksFile } from '../hooks/scenario';
import { archivedAt } from '../storage/archiveHelpers';
import {
  configKeysOf,
  countIn,
  firstCount,
  hasNumber,
  loadedWhens,
  metricsFixture,
  openPanel,
  recount,
  rowOf,
  setMetrics,
  SHOW_METRICS,
  storageCounts,
  waitForView,
  waitUntil,
  within,
  type MetricsFixture,
} from './helpers';

/** The webview tabs open in any group. */
function webviewTabs(): number {
  return window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) => tab.input instanceof TabInputWebview).length;
}

/** Whether every `config.*` term of `when` reads true in the settings VS Code holds now. */
function configTermsHold(when: string): boolean {
  return configKeysOf(when).every((key) => workspace.getConfiguration().get<unknown>(key) === true);
}

describe('metrics page', () => {
  const cleanup = new Cleanup();
  let fixture: MetricsFixture;

  before(async () => {
    fixture = await metricsFixture();
  });

  afterEach(async () => {
    await fixture.hooks.idle();
    await closeAllEditors();
    await cleanup.run();
  });

  /** Changes on disk stay out of these tests: only saves made here reach the recorder. */
  async function withoutDiskCapture(): Promise<void> {
    // User settings, as every setting in this file: a workspace write saves the workspace file, a save the page would count.
    await cleanup.setting('captureExternalChanges', 'off', ConfigurationTarget.Global);
  }

  /** A fresh file under alpha's `hooks/` with `text` on disk, deleted with its history on clean-up. */
  function newFile(prefix: string, text: string, ...subfolders: string[]): string {
    const file = hooksFile('alpha', prefix, '.txt', ...subfolders);
    cleanup.writeFile(fixture.store, file, text);
    return file;
  }

  it('hides Show Metrics from the palette and the History view title while metrics are off', async () => {
    await setMetrics(cleanup, false);
    for (const menu of ['commandPalette', 'view/title']) {
      const whens = loadedWhens(menu);
      assert.ok(whens.length > 0, `Show Metrics has no ${menu} entry`);
      for (const when of whens) {
        assert.ok(configKeysOf(when).includes('historyKeeper.metrics.enabled'), `${menu}: "${when}" does not read the setting`);
        assert.equal(configTermsHold(when), false, `${menu}: "${when}" holds while metrics are off`);
      }
    }
  });

  it('shows Show Metrics in the palette and the History view title once metrics are on', async () => {
    await setMetrics(cleanup, true);
    for (const menu of ['commandPalette', 'view/title']) {
      const whens = loadedWhens(menu);
      assert.ok(whens.length > 0, `Show Metrics has no ${menu} entry`);
      for (const when of whens) {
        assert.equal(configTermsHold(when), true, `${menu}: "${when}" does not hold while metrics are on`);
      }
    }
    assert.ok((await commands.getCommands(true)).includes(SHOW_METRICS), `${SHOW_METRICS} is not registered`);
  });

  it('opens the metrics page from Show Metrics', async () => {
    await setMetrics(cleanup, true);
    const panel = await openPanel(fixture.metrics);
    assert.equal(panel.visible, true);
    assert.deepEqual(
      panel.snapshot()?.groups.map((group) => group.title),
      ['Storage', 'Activity', 'Write speed'],
    );
  });

  it('keeps one page: Show Metrics again reveals the open one', async () => {
    await setMetrics(cleanup, true);
    await openPanel(fixture.metrics);
    await commands.executeCommand(SHOW_METRICS);
    await sleep(300);
    assert.equal(webviewTabs(), 1);
  });

  it("reports a save's versions under the versions written", async () => {
    const { store, hooks, metrics } = fixture;
    await withoutDiskCapture();
    await setMetrics(cleanup, true);
    const before = countIn((await openPanel(metrics)).snapshot(), 'activity.written') ?? 0;
    const file = newFile('metrics-save', 'on disk\n');

    await editAndSave(hooks, file, 'saved\n');

    const kept = (await versionsOf(store, file)).length;
    assert.ok(kept > 0, 'setup: the save kept no version');
    await waitForView(await openPanel(metrics), (view) => countIn(view, 'activity.written') === before + kept, `${before + kept} versions written`);
  });

  it('reports the write time of a save', async () => {
    const { hooks, metrics } = fixture;
    await withoutDiskCapture();
    await setMetrics(cleanup, true);
    const empty = (await openPanel(metrics)).snapshot();
    assert.equal(hasNumber(empty, 'speed.write'), false, `a write time before any write: ${JSON.stringify(empty)}`);
    const file = newFile('metrics-write-time', 'on disk\n');

    await editAndSave(hooks, file, 'saved\n');

    await waitForView(await openPanel(metrics), (view) => hasNumber(view, 'speed.write'), 'a write time');
  });

  it('counts a save whose content equals the newest version under unchanged', async () => {
    const { hooks, metrics } = fixture;
    await withoutDiskCapture();
    await cleanup.setting('skipUnchanged', true, ConfigurationTarget.Global);
    await setMetrics(cleanup, true);
    await openPanel(metrics);
    const file = newFile('metrics-unchanged', 'on disk\n');
    await editAndSave(hooks, file, 'kept\n');

    // Two edits, the second back to the saved text, leave the document dirty with the newest version's content.
    const document = await workspace.openTextDocument(Uri.file(file));
    const editor = await window.showTextDocument(document);
    const whole = (): Range => new Range(document.positionAt(0), document.positionAt(document.getText().length));
    assert.ok(await editor.edit((builder) => builder.replace(whole(), 'changed\n')), 'first edit failed');
    assert.ok(await editor.edit((builder) => builder.replace(whole(), 'kept\n')), 'second edit failed');
    assert.ok(await document.save(), 'save failed');
    await hooks.idle();

    await waitForView(await openPanel(metrics), (view) => countIn(view, 'activity.skipped.unchanged') === 1, 'one save skipped as unchanged');
  });

  it('counts a save of an excluded file under exclude', async () => {
    const { hooks, metrics } = fixture;
    await withoutDiskCapture();
    await cleanup.setting('exclude', ['**/hooks/metrics-excluded/**'], ConfigurationTarget.Global);
    await setMetrics(cleanup, true);
    await openPanel(metrics);
    const file = newFile('metrics-excluded', 'on disk\n', 'metrics-excluded');

    await editAndSave(hooks, file, 'saved\n');

    await waitForView(await openPanel(metrics), (view) => countIn(view, 'activity.skipped.exclude') === 1, 'one save skipped by exclude');
  });

  it('counts a known history written into the storage: its files, versions and plain versions', async () => {
    const { store, metrics } = fixture;
    await setMetrics(cleanup, true);
    const panel = await openPanel(metrics);
    const before = storageCounts(await firstCount(panel));

    // Two files gone from disk, with 3 and 2 plain versions a minute apart, written straight into alpha's storage.
    const known: readonly (readonly [string, number])[] = [
      [hooksFile('alpha', 'metrics-count', '.txt'), 3],
      [hooksFile('alpha', 'metrics-count', '.md'), 2],
    ];
    for (const [source, count] of known) {
      cleanup.forget(store, source);
      const { versionDir } = store.locate(source);
      const { name, ext } = nodePath.parse(source);
      fs.mkdirSync(versionDir, { recursive: true });
      for (let i = 1; i <= count; i++) {
        fs.writeFileSync(nodePath.join(versionDir, `${name}_${formatTimestamp(Date.now() - i * 60_000)}${ext}`), `version ${i}\n`);
      }
    }

    const after = storageCounts(await recount(panel, (view) => countIn(view, 'storage.versions') === before.versions + 5, `${before.versions + 5} versions`));
    assert.equal(after.files - before.files, 2, 'files with history');
    assert.equal(after.plain - before.plain, 5, 'plain versions');
    assert.equal(after.zipped, before.zipped, 'versions in zips');
  });

  it('counts the versions a save put into a zip under the versions in zips', async () => {
    const { store, hooks, metrics } = fixture;
    await withoutDiskCapture();
    await setMetrics(cleanup, true);
    const before = storageCounts(await firstCount(await openPanel(metrics)));
    const file = newFile('metrics-zipped', 'on disk\n');

    await editAndSave(hooks, file, 'saved\n');

    const versions = await versionsOf(store, file);
    const zipped = versions.filter((version) => archivedAt(version.versionPath) !== undefined).length;
    assert.ok(zipped > 0, 'setup: with storage.archive monthly the save should go into a zip');
    const panel = await openPanel(metrics);
    const after = storageCounts(await recount(panel, (view) => countIn(view, 'storage.zipped') === before.zipped + zipped, `${before.zipped + zipped} versions in zips`));
    assert.equal(after.versions - before.versions, versions.length, 'versions');
    assert.equal(after.plain - before.plain, versions.length - zipped, 'plain versions');
  });

  it('closes the page when metrics are turned off', async () => {
    const { metrics } = fixture;
    await setMetrics(cleanup, true);
    const panel = await openPanel(metrics);

    await setMetrics(cleanup, false);

    await waitUntil(() => metrics.panel() === undefined, 'the page to close');
    assert.equal(panel.visible, false);
    // VS Code removes a disposed panel's tab a little later.
    await waitUntil(() => webviewTabs() === 0, "the page's tab to close");
  });

  it('ends the storage count when metrics are turned off', async () => {
    const { metrics } = fixture;
    await setMetrics(cleanup, true);
    const panel = await openPanel(metrics);
    panel.refresh();

    await setMetrics(cleanup, false);

    await within(panel.whenCounted(), 5000, 'the count after metrics went off');
    await waitUntil(() => metrics.panel() === undefined, 'the page to close');
  });

  it('cancels the storage count when metrics are turned off: no census call once the page closed', async () => {
    const { metrics } = fixture;
    await setMetrics(cleanup, true);
    const hold = metrics.holdCensus();
    cleanup.defer(() => hold.release());
    const panel = await openPanel(metrics);
    await waitUntil(() => hold.waiting() > 0, 'the count to reach the held census port');
    const atClose = metrics.censusCalls();

    await setMetrics(cleanup, false);
    await waitUntil(() => metrics.panel() === undefined, 'the page to close');
    hold.release();

    await within(panel.whenCounted(), 5000, 'the cancelled count');
    await sleep(300);
    assert.equal(metrics.censusCalls(), atClose, 'census port calls after the page closed');
  });

  it('cancels the storage count when the page is closed: no census call once the tab is gone', async () => {
    const { metrics } = fixture;
    await setMetrics(cleanup, true);
    const hold = metrics.holdCensus();
    cleanup.defer(() => hold.release());
    const panel = await openPanel(metrics);
    await waitUntil(() => hold.waiting() > 0, 'the count to reach the held census port');
    const atClose = metrics.censusCalls();

    await closeAllEditors();
    await waitUntil(() => metrics.panel() === undefined, 'the page to close');
    hold.release();

    await within(panel.whenCounted(), 5000, 'the cancelled count');
    await sleep(300);
    assert.equal(metrics.censusCalls(), atClose, 'census port calls after the page closed');
  });

  it('counts the census port calls of a count that runs to its end', async () => {
    const { metrics } = fixture;
    await setMetrics(cleanup, true);
    const before = metrics.censusCalls();
    await firstCount(await openPanel(metrics));
    assert.ok(metrics.censusCalls() > before, `census port calls stayed at ${before}`);
  });

  it('counts two saves inside mergeWindow as one held for the window and one written at its end', async function () {
    this.timeout(40000);
    const { store, hooks, metrics } = fixture;
    const windowSeconds = 8;
    await withoutDiskCapture();
    // User settings: a workspace write would save the workspace file, a save the hooks would count too.
    await cleanup.setting('mergeWindow', windowSeconds, ConfigurationTarget.Global);
    await waitUntil(() => workspace.getConfiguration('historyKeeper').get<unknown>('mergeWindow') === windowSeconds, `mergeWindow to read ${windowSeconds}`);
    // A save the settings writes caused ends its window here, before metrics start counting.
    await hooks.idle();
    await setMetrics(cleanup, true);
    const start = (await openPanel(metrics)).snapshot();
    const before = {
      deferred: countIn(start, 'activity.skipped.deferred') ?? 0,
      held: countIn(start, 'activity.held') ?? 0,
      written: countIn(start, 'activity.written') ?? 0,
    };
    const file = newFile('metrics-window', 'on disk\n');
    const document = await workspace.openTextDocument(Uri.file(file));
    const editor = await window.showTextDocument(document);
    const whole = (): Range => new Range(document.positionAt(0), document.positionAt(document.getText().length));

    // The first save is kept at once and opens the window. Wait for its version: idle() would wait the window out.
    assert.ok(await editor.edit((builder) => builder.replace(whole(), 'first\n')), 'first edit failed');
    const firstSavedAt = Date.now();
    assert.ok(await document.save(), 'first save failed');
    await waitUntil(async () => (await versionsOf(store, file)).some((version) => version.kind === 'save'), "the first save's version");
    // A held save of the same whole second takes the first version's name and replaces it, leaving one `save`: the second
    // save waits for the next second (a fast host saves both within one, as 1.81 did).
    const firstTime = (await versionsOf(store, file)).find((version) => version.kind === 'save')?.time ?? Date.now();
    await waitUntil(() => Date.now() >= firstTime + 1050, 'the second after the first version');
    assert.ok(await editor.edit((builder) => builder.replace(whole(), 'second\n')), 'second edit failed');
    assert.ok(await document.save(), 'second save failed');
    const gap = Date.now() - firstSavedAt;
    // The window ends `mergeWindow` seconds after the whole second of the first version, so a second must be left.
    assert.ok(gap < (windowSeconds - 2) * 1000, `setup: the second save came ${gap} ms after the first, too late for the window`);
    // Waits out the window: the held save is written at its end.
    await hooks.idle();

    const versions = await versionsOf(store, file);
    assert.equal(versions.filter((version) => version.kind === 'save').length, 2, `setup: ${JSON.stringify(versions.map((version) => version.kind))}`);
    const view = await waitForView(await openPanel(metrics), (candidate) => (countIn(candidate, 'activity.held') ?? 0) === before.held + 1, 'one version written at the end of a window');
    assert.equal((countIn(view, 'activity.skipped.deferred') ?? 0) - before.deferred, 1, 'saves held for the merge window');
    assert.equal((countIn(view, 'activity.written') ?? 0) - before.written, versions.length, 'versions written');
  });

  it('starts the activity from zero when metrics are turned on again', async () => {
    const { hooks, metrics } = fixture;
    await withoutDiskCapture();
    await setMetrics(cleanup, true);
    await openPanel(metrics);
    await editAndSave(hooks, newFile('metrics-restart', 'on disk\n'), 'saved\n');
    await waitForView(await openPanel(metrics), (view) => (countIn(view, 'activity.written') ?? 0) > 0, 'the save on the page');

    await setMetrics(cleanup, false);
    await waitUntil(() => metrics.panel() === undefined, 'the page to close');
    await setMetrics(cleanup, true);

    const view = (await openPanel(metrics)).snapshot();
    assert.equal(countIn(view, 'activity.written') ?? 0, 0, JSON.stringify(view));
    assert.match(view?.since ?? '', /^Since \d{2}:\d{2}$/);
  });

  it('makes no recorder calls while metrics are off, across a save', async () => {
    const { hooks, metrics } = fixture;
    await withoutDiskCapture();
    await setMetrics(cleanup, false);
    const before = metrics.recorderCalls();

    await editAndSave(hooks, newFile('metrics-off', 'on disk\n'), 'saved\n');
    await sleep(300);

    assert.equal(metrics.recorderCalls(), before);
  });

  it('reports to the recorder once metrics are on', async () => {
    const { hooks, metrics } = fixture;
    await withoutDiskCapture();
    await setMetrics(cleanup, true);
    await openPanel(metrics);
    const before = metrics.recorderCalls();

    await editAndSave(hooks, newFile('metrics-on', 'on disk\n'), 'saved\n');

    assert.ok(metrics.recorderCalls() > before, `recorder calls stayed at ${before}`);
  });

  // HK-71: Refresh always gets a visible answer, also when the count finds nothing new and ends between two ticks, and
  // the page still gets at most one update a second while visible, across hide and reveal.
  describe('Refresh and the rate of posts (HK-71)', () => {
    /** Waits until a whole tick passes with no post, so later posts come from what the test does. */
    async function quiet(panel: MetricsPanelTestHooks): Promise<void> {
      await waitUntil(
        async () => {
          const before = panel.posts();
          await sleep(1200);
          return panel.posts() === before;
        },
        'the page to stop posting',
        10000,
      );
    }

    /** Hides the page: opens `file` in the editor group the page is in. */
    async function hidePanelBehind(panel: MetricsPanelTestHooks, file: string): Promise<void> {
      await window.showTextDocument(await workspace.openTextDocument(Uri.file(file)), { viewColumn: ViewColumn.Active, preview: false });
      await waitUntil(() => !panel.visible, 'the page to hide');
    }

    /** Keeps the activity changing until `deadline` (epoch ms): a checkpoint of `file` every 150 ms, each a version written. */
    async function keepWriting(store: HistoryStore, file: string, deadline: number): Promise<void> {
      for (let n = 0; Date.now() < deadline; n++) {
        await store.saveVersion(file, { kind: 'checkpoint', force: true, content: new TextEncoder().encode(`checkpoint ${n}\n`) });
        const left = deadline - Date.now();
        if (left > 0) {
          await sleep(Math.min(150, left));
        }
      }
    }

    it('HK-71: answers Refresh on an unchanged storage with a post of the finished count within 2 seconds', async () => {
      const { metrics } = fixture;
      await withoutDiskCapture();
      await setMetrics(cleanup, true);
      const panel = await openPanel(metrics);
      await firstCount(panel);
      await quiet(panel);
      const before = panel.posts();

      panel.refresh();

      await waitUntil(
        () => panel.posts() > before && panel.snapshot()?.counting === false && rowOf(panel.snapshot(), 'storage.countedAt') !== undefined,
        `a post of the finished count after Refresh (posts ${before} -> ${panel.posts()})`,
        2000,
      );
    });

    it('HK-71: posts nothing while the page is hidden, though the activity changes', async () => {
      const { store, metrics } = fixture;
      await withoutDiskCapture();
      await setMetrics(cleanup, true);
      const file = newFile('metrics-hidden', 'on disk\n');
      const panel = await openPanel(metrics);
      await firstCount(panel);
      await hidePanelBehind(panel, file);
      const before = panel.posts();

      await keepWriting(store, file, Date.now() + 2500);

      assert.equal(panel.posts(), before, 'posts to the hidden page');
    });

    it('HK-71: keeps at most one post a second after a reveal, plus the one the reveal forces', async () => {
      const { store, metrics } = fixture;
      await withoutDiskCapture();
      await setMetrics(cleanup, true);
      const file = newFile('metrics-reveal', 'on disk\n');
      const panel = await openPanel(metrics);
      await firstCount(panel);
      await hidePanelBehind(panel, file);
      const before = panel.posts();
      const deadline = Date.now() + 3000;

      await openPanel(metrics);
      await keepWriting(store, file, deadline);

      const posted = panel.posts() - before;
      assert.ok(posted >= 1, 'the reveal posted nothing');
      assert.ok(posted <= 4, `${posted} posts in the 3 seconds after the reveal`);
    });
  });
});
