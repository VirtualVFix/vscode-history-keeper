// The size trim notice: the first trim of a project's history in a window shows one information message through
// `ui.ask`, with the count, the MB freed, the limit and an Open Settings button that opens the Settings editor; later
// trims of that project in the window show none. A trim that stops over the limit because only versions it may not
// remove are left warns once per project per window through `ui.warn`.
//
// `resetTrimNotices()` before each test forgets which projects were noticed or warned in this window, so a trim an
// earlier test caused can't hide this test's first one. The store writes in a fresh temp folder of each test's own.
import * as assert from 'node:assert/strict';
import { window } from 'vscode';
import type { HistoryStore, StorageTrim } from '../../../src/contracts';
import { commandFile, uniqueName, userSetting, writeToTempFolder } from '../commands/helpers';
import { assertArchivesOn, LIMIT_MB, randomContent, recordTrims, saveTrigger, seedTrimScene, untilSizeChecked, waitForTrims } from '../storage/sizeTrimHelpers';
import { Cleanup, closeAllEditors, hooksFixture, recordMessages, sleep, waitFor, type HooksFixture, type UiCall } from './helpers';
import { recordAsk, type AskCall } from './scenario';

const OPEN_SETTINGS = 'Open Settings';

/** The notice's text for `trim` of alpha's history under `LIMIT_MB`. */
function noticeText(trim: StorageTrim): string {
  const versions = trim.removed === 1 ? 'version' : 'versions';
  const mb = (trim.bytes / (1024 * 1024)).toFixed(1);
  return `Removed ${trim.removed} ${versions} (${mb} MB) from the history of alpha to keep it under ${LIMIT_MB} MB.`;
}

/** The stuck warning's text for alpha under `LIMIT_MB`. */
const STUCK_TEXT = `The history of alpha is over ${LIMIT_MB} MB, and only versions the trim keeps are left. Raise historyKeeper.storage.maxSizeMB to keep more.`;

/** The trim notices among `asks`. */
function notices(asks: readonly AskCall[]): AskCall[] {
  return asks.filter((ask) => ask.message.startsWith('Removed '));
}

/** The warnings among `messages`. */
function warnings(messages: readonly UiCall[]): string[] {
  return messages.filter((message) => message.method === 'warn').map((message) => message.message);
}

/** Whether a tab of any group is the Settings editor. */
function settingsEditorOpen(): boolean {
  return window.tabGroups.all.some((group) => group.tabs.some((tab) => tab.label === 'Settings'));
}

describe('size trim notice', function () {
  // A scene is nine saves into a month archive, then a trim.
  this.timeout(60000);
  const cleanup = new Cleanup();
  let fixture: HooksFixture;
  let store: HistoryStore;

  before(async () => {
    fixture = await hooksFixture();
    store = fixture.store;
  });

  beforeEach(async () => {
    await closeAllEditors();
    fixture.hooks.resetTrimNotices();
  });

  afterEach(async () => {
    try {
      // A size check still reading the temp root must end before clean-up removes it.
      await untilSizeChecked(fixture.hooks);
      await closeAllEditors();
    } finally {
      await cleanup.run();
    }
  });

  /** Seeds alpha's history over `LIMIT_MB` with no limit set, then sets the limit and saves: the save trims it. */
  async function firstTrim(): Promise<StorageTrim[]> {
    const scene = await seedTrimScene(cleanup, store, fixture.hooks);
    const trims = recordTrims(cleanup, store);
    await userSetting(cleanup, 'storage.maxSizeMB', LIMIT_MB);
    assert.equal(trims.length, 0, 'setup: a size trim ran before the save');
    await saveTrigger(store, scene);
    // The save resolves before its size check: wait for the check and the trim it queued.
    await untilSizeChecked(fixture.hooks);
    assert.equal(trims.length, 1, `setup: ${trims.length} size trims had run once the store was idle after the save`);
    assert.ok((trims[0]?.removed ?? 0) > 0, 'setup: the first trim removed nothing');
    return trims;
  }

  /**
   * A history only versions the trim may not remove are left in: under `newestVersions`, three files with one version
   * each of 20,000 bytes, then a save of an older version of the first file. Its newest version and the version just
   * written stay, and so does the newest version of the other two, so the project stays over `LIMIT_MB`.
   */
  async function stuckTrim(): Promise<StorageTrim[]> {
    assertArchivesOn();
    await userSetting(cleanup, 'captureExternalChanges', 'off');
    await userSetting(cleanup, 'storage.maxSizeMB', 0);
    await writeToTempFolder(cleanup, store, fixture.hooks, 'size-stuck');
    const start = Math.floor(Date.now() / 1000) * 1000;
    const sources = ['a', 'b', 'c'].map((name) => commandFile(cleanup, store, 'alpha', uniqueName(`stuck-${name}`, '.dat'), `${name}\n`));
    for (const [index, source] of sources.entries()) {
      const outcome = await store.saveVersion(source, { kind: 'save', content: randomContent(20000), time: start - (600 - index * 100) * 1000, force: true });
      assert.ok(outcome.saved, `setup: the version of ${source} was not saved`);
    }
    const trims = recordTrims(cleanup, store);
    await userSetting(cleanup, 'storage.trimOrder', 'newestVersions');
    await userSetting(cleanup, 'storage.maxSizeMB', LIMIT_MB);
    assert.equal(trims.length, 0, 'setup: a size trim ran before the save');
    const outcome = await store.saveVersion(sources[0] ?? '', { kind: 'save', content: randomContent(1000), time: start - 1000 * 1000, force: true });
    assert.ok(outcome.saved, 'setup: the older version of the first file was not saved');
    // The save resolves before its size check: wait for the check and the trim it queued.
    await untilSizeChecked(fixture.hooks);
    assert.equal(trims.length, 1, `setup: ${trims.length} size trims had run once the store was idle after the save`);
    assert.equal(trims[0]?.stuck, true, `setup: the trim is not stuck: ${JSON.stringify(trims[0])}`);
    return trims;
  }

  it('shows one notice through ui.ask at the first size trim of a project in this window, with the count, the MB freed, the limit and an Open Settings button', async () => {
    const asks = recordAsk(cleanup, fixture.hooks, undefined);
    recordMessages(cleanup, fixture.hooks);

    const trims = await firstTrim();
    await waitFor(() => notices(asks).length > 0, 'the trim notice');
    await sleep(300);

    const [trim] = trims;
    assert.ok(trim);
    assert.deepEqual(notices(asks), [{ message: noticeText(trim), modal: false, detail: undefined, actions: [OPEN_SETTINGS] }]);
  });

  it('shows no notice at a second size trim of the same project in this window', async () => {
    const asks = recordAsk(cleanup, fixture.hooks, undefined);
    recordMessages(cleanup, fixture.hooks);
    const trims = await firstTrim();
    await waitFor(() => notices(asks).length > 0, 'setup: the notice of the first trim');

    // A lower limit and Purge Old Versions trim the same project a second time.
    await userSetting(cleanup, 'storage.maxSizeMB', 0.03);
    await store.purge();
    await waitForTrims(trims, 2, 'the second size trim');
    assert.ok((trims[1]?.removed ?? 0) > 0, 'setup: the second trim removed nothing');
    await sleep(300);

    assert.equal(notices(asks).length, 1, `notices: ${JSON.stringify(notices(asks))}`);
  });

  it('opens the Settings editor when the notice is answered with Open Settings', async () => {
    recordAsk(cleanup, fixture.hooks, OPEN_SETTINGS);
    recordMessages(cleanup, fixture.hooks);
    assert.ok(!settingsEditorOpen(), 'setup: the Settings editor is open already');

    await firstTrim();

    await waitFor(settingsEditorOpen, 'the Settings editor to open');
  });

  it("warns once through ui.warn when a newestVersions trim is left with only the version just written and each file's newest version, still over the limit", async () => {
    recordAsk(cleanup, fixture.hooks, undefined);
    const messages = recordMessages(cleanup, fixture.hooks);

    await stuckTrim();
    await waitFor(() => warnings(messages).length > 0, 'the stuck warning');
    await sleep(300);

    assert.deepEqual(warnings(messages), [STUCK_TEXT]);
  });

  it('warns no second time at a later stuck trim of the same project in this window', async () => {
    recordAsk(cleanup, fixture.hooks, undefined);
    const messages = recordMessages(cleanup, fixture.hooks);
    const trims = await stuckTrim();
    await waitFor(() => warnings(messages).length > 0, 'setup: the warning of the first stuck trim');

    // Purge Old Versions trims the same project again, and it is stuck again.
    await store.purge();
    await waitForTrims(trims, 2, 'the second stuck trim');
    assert.equal(trims[1]?.stuck, true, `setup: the second trim is not stuck: ${JSON.stringify(trims[1])}`);
    await sleep(300);

    assert.equal(warnings(messages).length, 1, `warnings: ${JSON.stringify(warnings(messages))}`);
  });
});
